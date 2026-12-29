import { describe, expect, it } from 'vitest';
import { calibrationChecks, calibrationEvidence, debiasedCalibrationError, DEFAULT_CALIBRATION_RULES, expectedCalibrationError, logit, mulberry32, sigmoid, type CalibrationObs } from '../src';

const passes = (o: CalibrationObs[]) => calibrationChecks(calibrationEvidence(o), DEFAULT_CALIBRATION_RULES).every(c => c.ok);

/** Independent markets on 30 days; `truth` = what happens when the forecaster says p. */
function sample(n: number, truth: (p: number) => number, rng: () => number, forecast = () => 0.05 + 0.9 * rng()): CalibrationObs[] {
  return Array.from({ length: n }, (_, i) => {
    const p = forecast();
    return { p, y: rng() < truth(p) ? 1 : 0, market: `m${i}`, event: `e${i}`, day: i % 30 };
  });
}
function passRate(n: number, truth: (p: number) => number, rule = passes, runs = 200): number {
  const rng = mulberry32(17);
  let k = 0;
  for (let i = 0; i < runs; i++) if (rule(sample(n, truth, rng))) k++;
  return k / runs;
}
const oldRule = (o: CalibrationObs[]) => expectedCalibrationError(o) <= 0.05;

describe('calibration test of the live gate', () => {
  it('lets a calibrated forecaster through once there is enough evidence', () => {
    expect(passRate(1000, p => p)).toBeGreaterThan(0.9);
  }, 30_000);
  it('refuses materially wrong forecasters at the smallest sample the gate accepts, and at a large one', () => {
    const wrong: ((p: number) => number)[] = [
      p => sigmoid(0.6 * logit(p)),
      p => sigmoid(1.6 * logit(p)),
      p => Math.max(0.01, p - 0.08),
      p => Math.min(0.99, p + 0.08),
      // fine on average and in slope, wrong in between
      p => p + 0.12 * Math.sin(4 * Math.PI * p) * (p > 0.05 && p < 0.95 ? 1 : 0),
    ];
    for (const truth of wrong) for (const n of [300, 1000]) expect(passRate(n, truth, passes, 100)).toBeLessThan(0.1);
  }, 30_000);
  it('is not taken in by a forecaster five points off, whom the old rule let through ever more often', () => {
    const off = (p: number) => Math.max(0.01, p - 0.05);
    expect(passRate(300, off)).toBeLessThan(0.12);
    expect(passRate(1500, off, oldRule)).toBeGreaterThan(passRate(1500, off) + 0.1);
  }, 30_000);
  it('fails on too little evidence instead of passing', () => {
    expect(passRate(60, p => p)).toBe(0);
    expect(passes([])).toBe(false);
    // always near 50%: right on average, but nothing shows that 80% would mean 80%
    const rng = mulberry32(3);
    const flat = calibrationEvidence(sample(2000, p => p, rng, () => 0.49 + 0.02 * rng()));
    expect(flat.slope.high - flat.slope.low).toBeGreaterThan(1);
    // the same forecast every time has no slope at all
    expect(calibrationEvidence(sample(2000, p => p, rng, () => 0.5)).slope.high).toBe(Infinity);
    // every market on one day
    expect(passes(sample(2000, p => p, rng).map(o => ({ ...o, day: 1 })))).toBe(false);
  });
  it('counts events: the same thousand outcomes in twenty events do not pass', () => {
    const rng = mulberry32(9);
    const obs = Array.from({ length: 1000 }, (_, i) => {
      const p = i % 2 ? 0.7 : 0.3;
      return { p, y: (i % 20 < 14 ? p > 0.5 : p < 0.5) && rng() < 0.98 ? 1 : 0, market: `m${i}`, event: `m${i}`, day: i };
    });
    const alone = calibrationEvidence(obs);
    const clustered = calibrationEvidence(obs.map((o, i) => ({ ...o, event: `e${i % 20}` })));
    expect(clustered.bias.value).toBe(alone.bias.value);
    expect(clustered.bias.high - clustered.bias.low).toBeGreaterThan(3 * (alone.bias.high - alone.bias.low));
  });
  it('covers the true slope as often as it says', () => {
    const rng = mulberry32(23);
    let inside = 0;
    for (let i = 0; i < 300; i++) {
      const { slope } = calibrationEvidence(sample(400, p => sigmoid(0.8 * logit(p)), rng));
      if (slope.low < 0.8 && slope.high > 0.8) inside++;
    }
    // a 90% interval, the widest of three estimates
    expect(inside / 300).toBeGreaterThan(0.87);
  });
  it('takes the noise out of the binned error', () => {
    const rng = mulberry32(29);
    let raw = 0;
    let clean = 0;
    for (let i = 0; i < 100; i++) {
      const o = sample(300, p => p, rng);
      raw += expectedCalibrationError(o) / 100;
      clean += debiasedCalibrationError(o) / 100;
    }
    expect(raw).toBeGreaterThan(0.05);
    expect(clean).toBeLessThan(0.03);
    expect(debiasedCalibrationError(sample(20_000, p => Math.max(0, p - 0.1), rng, () => 0.2 + 0.6 * rng()))).toBeCloseTo(0.1, 1);
  });
});

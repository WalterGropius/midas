import { describe, expect, it } from 'vitest';
import { decisionStatus, reason, REASON_CLASS, type ReasonCode } from '../src';

describe('decisionStatus', () => {
  it('approves only when nothing objects', () => expect(decisionStatus([])).toBe('approved'));

  it('puts a hard rule above missing data, and missing data above a passing condition', () => {
    const [hard, data, transient] = (['longshot', 'no_book', 'spread_wide'] as const).map(c => reason(c, ''));
    expect(decisionStatus([transient, data, hard])).toBe('skip');
    expect(decisionStatus([transient, data])).toBe('blocked');
    expect(decisionStatus([transient])).toBe('wait');
  });

  it('never approves on any code', () => {
    for (const code of Object.keys(REASON_CLASS) as ReasonCode[]) expect(decisionStatus([reason(code, '')])).not.toBe('approved');
  });
});

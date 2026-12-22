// The record file is the only copy of the track record while a database is
// being replaced, so the encoding has to be lossless and the check honest.
import { describe, expect, it } from 'vitest';
import { Identity, Timestamp } from 'spacetimedb';
import { decode, encode, RECORD_TABLES } from '../src/record-export';
import { batches, checkTable, parseRecord } from '../src/record-import';

const roundTrip = (v: unknown) => decode(JSON.parse(JSON.stringify(encode(v))));

describe('record encoding', () => {
  it('reads every column type back exactly', () => {
    const row = {
      id: 9_007_199_254_740_993n, // beyond what a JSON number can hold
      timeStopMicros: -1n,
      owner: Identity.fromString('c2'.repeat(32)),
      createdAt: new Timestamp(1_790_000_000_123_456n),
      prob: 0.1 + 0.2,
      brier: Number.NaN,
      risk: { strategy: 'both', maxPositionPct: 0.03 },
      strategyCaps: [{ strategy: 'carry', maxPct: 0.1 }],
      embedding: [Math.fround(1 / 3), -0.25],
      note: 'line\n“quoted” {"$int":"5"}',
      closed: false,
    };
    expect(roundTrip(row)).toEqual(row);
  });

  it('keeps an absent optional column absent', () => {
    expect(roundTrip({ id: 1n, outcome: undefined })).toEqual({ id: 1n });
    expect(roundTrip({ id: 1n, outcome: 0 })).toEqual({ id: 1n, outcome: 0 });
  });
});

describe('record import', () => {
  it('refuses files it does not understand', () => {
    expect(() => parseRecord('{"format":"other"}')).toThrow(/not a MIDAS record/);
    expect(() => parseRecord('{"format":"midas-record","version":99,"tables":{}}')).toThrow(/version 99/);
    expect(() => parseRecord('{"format":"midas-record","version":1,"tables":{"operator":[]}}')).toThrow(/operator/);
  });

  it('carries no roles', () => {
    expect(Object.keys(RECORD_TABLES).filter(t => t.startsWith('operator'))).toEqual([]);
  });

  it('batches by count and size without losing or reordering rows', () => {
    const rows = [...Array.from({ length: 1201 }, (_, i) => ({ i })), { i: 1201, text: 'x'.repeat(1_500_000) }, { i: 1202 }];
    const out = [...batches(rows)];
    expect(out.flat()).toEqual(rows);
    expect(out.map(b => b.length)).toEqual([500, 500, 201, 1, 1]);
  });

  it('reports rows that are missing or differ', () => {
    const file = [{ id: 1n, shares: 5 }, { id: 2n, shares: 6 }, { id: 3n, shares: 7 }].map(encode);
    const check = checkTable('position', file, 0, [{ id: 1n, shares: 5 }, { id: 2n, shares: 60 }]);
    expect(check).toMatchObject({ inFile: 3, after: 2, missing: 1, differs: 1 });
  });

  it('expects live approval to be dropped, and nothing else', () => {
    const live = { id: 1n, mode: 'live', liveApproved: true, status: 'running', statusReason: '', cashUsd: 100 };
    const back = { ...live, liveApproved: false, status: 'pending_approval', statusReason: 'restored' };
    expect(checkTable('session', [encode(live)], 0, [back]).differs).toBe(0);
    expect(checkTable('session', [encode(live)], 0, [{ ...back, cashUsd: 1 }]).differs).toBe(1);
    expect(checkTable('session', [encode({ ...live, mode: 'paper' })], 0, [{ ...back, mode: 'paper' }]).differs).toBe(1);
  });
});

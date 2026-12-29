import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fnv1a64, hamming64, simhash64, tokens } from '../src/text';
import { TEXT_HASH_WASM } from '../src/text-hash';

// The definitions, in BigInt: what the WebAssembly must answer bit for bit.
const MASK = 0xffffffffffffffffn;
function fnvRef(text: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) h = ((h ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n) & MASK;
  return h;
}
function simhashRef(text: string): bigint {
  const toks = tokens(text);
  const v = new Array<number>(64).fill(0);
  for (const f of [...toks, ...toks.slice(1).map((t, i) => `${toks[i]}_${t}`)]) {
    const h = fnvRef(f);
    for (let i = 0; i < 64; i++) v[i]! += (h >> BigInt(i)) & 1n ? 1 : -1;
  }
  return v.reduce((out, n, i) => (n > 0 ? out | (1n << BigInt(i)) : out), 0n);
}
const hammingRef = (a: bigint, b: bigint) => (a ^ b).toString(2).replaceAll('0', '').length;

let seed = 7;
const rand = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n | 0;
const WORDS = 'fed holds rates cpi 25bp 4.5% opec cuts output š€ příběh storm lands election final $92 x yz'.split(' ');
const headline = (n: number) => Array.from({ length: n }, () => WORDS[rand(WORDS.length)]! + (rand(3) ? '' : rand(1e6))).join(' ');

describe('text hashes in WebAssembly', () => {
  it('is the module text-hash.hex describes', () => {
    const hex = readFileSync(new URL('../src/text-hash.hex', import.meta.url), 'utf8')
      .split('\n')
      .flatMap(l => l.replace(/;.*/, '').replace(/^\w+:/, '').trim().split(/\s+/))
      .filter(Boolean);
    expect(Buffer.from(TEXT_HASH_WASM, 'base64').toString('hex')).toBe(hex.join(''));
  });

  it('gives the published FNV-1a values', () => {
    expect(fnv1a64('')).toBe('cbf29ce484222325');
    expect(fnv1a64('a')).toBe('af63dc4c8601ec8c');
    expect(fnv1a64('foobar')).toBe('85944171f73967e8');
  });

  it('matches BigInt on 2,000 headlines of 0 to 40 words', () => {
    for (let i = 0; i < 2000; i++) {
      const a = headline(i % 41);
      const b = headline(1 + (i % 7));
      expect(fnv1a64(a)).toBe(fnvRef(a).toString(16).padStart(16, '0'));
      expect(simhash64(a)).toBe(simhashRef(a));
      expect(hamming64(simhash64(a), simhash64(b))).toBe(hammingRef(simhashRef(a), simhashRef(b)));
    }
    // the BigInt reference is slow on a busy machine; the time limit is not what is tested
  }, 30_000);

  it('compares the extreme bit patterns', () => {
    expect(hamming64(0n, MASK)).toBe(64);
    expect(hamming64(1n << 63n, 0n)).toBe(1);
    expect(hamming64(MASK, MASK)).toBe(0);
  });

  it('hashes text longer than one call takes, and survives a hostile title', () => {
    const long = headline(20_000);
    expect(long.length).toBeGreaterThan(98_300);
    expect(fnv1a64(long)).toBe(fnvRef(long).toString(16).padStart(16, '0'));
    // Every counter as high as it goes: the shortest words there are, up to the limit.
    const short = 'ab '.repeat(16_383);
    expect(simhash64(short)).toBe(simhashRef(short));
    expect(typeof simhash64(long)).toBe('bigint');
    expect(simhash64('x'.repeat(200_000))).toBe(0n);
  });
});

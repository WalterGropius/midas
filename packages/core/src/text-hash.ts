// The 64-bit hashes behind news dedupe, as hand-written WebAssembly. BigInt
// arithmetic allocates on every step, which made these the slowest part of
// reading a headline. The source of the bytes is text-hash.hex, checked with
// `zero` (zerolang.ai): zero pack, then zero verify-wasm-leaf --target
// wasm32-browser. test/text-hash.test.ts keeps the two files in step and
// compares every function with its BigInt definition.

export const TEXT_HASH_WASM =
  'AGFzbQEAAAABFgRgAX4AYAJ+fwF+YAF/AX5gAn5+AX8DBQQAAQIDBQQBAQICBywEBm1lbW9yeQIAB2ZudjFhNjQAAQlzaW1oYXNoNjQAAgloYW1taW5nNjQAAwqLBARNAgF/AXv9DAEAAgAEAAgAEAAgAEAAgAAhAgNAIAEgAf0ABAAgAKf9ECAC/U4gAv0t/ZEB/QsEACAAQgiIIQAgAUEQaiIBQYABSQ0ACwtKAQJ/IAFFBEAgAA8LQYABIQIDQCACQf7/B0sEQCAADwsgACACLwEArYVCs4OAgIAgfiEAIAJBAmohAiADQQFqIgMgAUkNAAsgAAvlAgMFfwJ+AXsgAEUEQEIADwtBACAI/QsEAEEAIAj9CwQQQQAgCP0LBCBBACAI/QsEMEEAIAj9CwRAQQAgCP0LBFBBACAI/QsEYEEAIAj9CwRwQYABIQFCpcaIocicp/lLIQYDQCABQf7/B0sEQEIADwsgAS8BACIDRQRAIAYQACAEQQFqIQQgBQRAIAcQACAEQQFqIQQLIAZC3wCFQrODgICAIH4hB0EBIQVCpcaIocicp/lLIQYFIAYgA62FQrODgICAIH4hBiAHIAOthUKzg4CAgCB+IQcLIAFBAmohASACQQFqIgIgAEkNAAsgBEEBdv0QIQhBAP0ABAAgCP0xQQD9AAQQIAj9Mf1l/WStQQD9AAQgIAj9MUEA/QAEMCAI/TH9Zf1krUIQhoRBAP0ABEAgCP0xQQD9AARQIAj9Mf1l/WStQiCGhEEA/QAEYCAI/TFBAP0ABHAgCP0x/WX9ZK1CMIaECwkAIAAgAYV7pws=';

/** UTF-16 units one call takes. It also keeps the bit counters inside 16 bits. */
const MAX_UNITS = 49_150;
const FNV_OFFSET = 0xcbf29ce484222325n;

interface Kernel {
  memory: WebAssembly.Memory;
  fnv1a64(state: bigint, units: number): bigint;
  simhash64(units: number): bigint;
  hamming64(a: bigint, b: bigint): number;
}

let kernel: { fn: Kernel; units: Uint16Array } | undefined;

/** Made on first use, so importing @midas/core costs nothing. */
function load() {
  if (!kernel) {
    const bytes = Uint8Array.from(atob(TEXT_HASH_WASM), c => c.charCodeAt(0));
    const fn = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as unknown as Kernel;
    kernel = { fn, units: new Uint16Array(fn.memory.buffer, 128, MAX_UNITS) };
  }
  return kernel;
}

/** FNV-1a over UTF-16 units, 64 bits. */
export function fnv(text: string): bigint {
  const { fn, units } = load();
  let h = FNV_OFFSET;
  for (let from = 0; from < text.length; from += MAX_UNITS) {
    const n = Math.min(MAX_UNITS, text.length - from);
    for (let i = 0; i < n; i++) units[i] = text.charCodeAt(from + i);
    h = fn.fnv1a64(h, n);
  }
  return BigInt.asUintN(64, h);
}

/**
 * SimHash of the words and of each pair of neighbours joined by "_". Reads the
 * first 49,150 characters' worth of words, far past any headline.
 */
export function simhashWords(words: readonly string[]): bigint {
  const { fn, units } = load();
  let n = 0;
  for (const w of words) {
    if (n + w.length >= MAX_UNITS) break;
    for (let i = 0; i < w.length; i++) units[n++] = w.charCodeAt(i);
    units[n++] = 0; // ends the word
  }
  return BigInt.asUintN(64, fn.simhash64(n));
}

/** How many bits differ. */
export function hamming(a: bigint, b: bigint): number {
  return load().fn.hamming64(a, b);
}
